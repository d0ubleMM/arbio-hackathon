import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import {
  asId,
  type BuildingId,
  type ReservationId,
  type StaffId,
  type UnitId,
} from '../../core/contracts/ids'
import type { Team, TicketPriority } from '../../core/contracts/common'
import { createDirectory } from '../directory'
import { createPilotApp } from './app'
import { loadPilotReference } from './reference'
import { openPilotStore } from './store'
import { createWorkloadService } from './workload-service'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const source = { kind: 'system', component: 'ticket-connector' } as const
async function queuedJob(s: ReturnType<typeof openPilotStore>, team: Team, priority: TicketPriority) {
  const unitId = asId<UnitId>('test-unit'),
    buildingId = asId<BuildingId>('test-building')
  const caseId = await s.openCase({
    reservationId: asId<ReservationId>(randomUUID()),
    unitId,
    buildingId,
    language: 'de',
  })
  const ticketId = s.ids.next('ticket')
  await s.engine.submit([
    {
      actor: source,
      payload: {
        type: 'ticket.created',
        caseIds: [caseId],
        ticketId,
        scope: { level: 'unit', unitId, buildingId },
        team,
        title: 'Service',
        guestLabel: 'Dienst',
        category: 'tap',
        priority,
        needsAccess: false,
        dedupeKey: ticketId,
        derivedFrom: { playbookId: 'fixture', playbookVersion: 1, workRuleId: 'test' },
        brief: {
          problem: [],
          tried: [],
          equipment: [],
          missingEquipment: [],
          evidence: [],
          access: { mode: 'unknown' },
          likelyParts: [],
        },
      },
    },
    {
      actor: source,
      payload: {
        type: 'ticket.external_synced',
        operation: 'create',
        ticketId,
        externalId: 'EXT-' + ticketId,
        system: 'pilot-external',
      },
    },
  ])
  return { caseId, ticketId }
}

it('announces cumulative ETA movements per guest, executes delegated forecast work and retries without repeats', async () => {
  const clock = { now: () => new Date('2026-11-28T09:00:00Z') },
    s = openPilotStore(':memory:', { clock })
  try {
    const directory = {
      ...createDirectory(loadPilotReference().reference),
      listContractors: () => [],
      listParties: () => [],
    }
    const service = createWorkloadService(s, directory, 25, { maintenance: 1 })
    const a = await queuedJob(s, 'maintenance', 'low')
    const messages = () =>
      s.engine.eventsOfCase(a.caseId).filter((e) => e.payload.type === 'agent.message_sent')
    await service.refresh()
    expect(messages()).toHaveLength(1)
    const first = service.guestEstimate(s.engine.world().cases[a.caseId], a.ticketId)
    expect(first).toBeTruthy()
    await service.refresh()
    expect(messages()).toHaveLength(1)
    await queuedJob(s, 'maintenance', 'emergency')
    await service.refresh()
    const next = service.guestEstimate(s.engine.world().cases[a.caseId], a.ticketId)
    expect(Date.parse(next!) - Date.parse(first!)).toBeGreaterThanOrEqual(25 * 60_000)
    expect(messages()).toHaveLength(2)
    expect(s.engine.world().cases[a.caseId].transcript.at(-1)?.text).toContain('später')
    const staff = asId<StaffId>('operator'),
      command = { requestId: randomUUID(), ticketId: a.ticketId, target: 'agent', step: 'refresh_forecast' }
    await service.delegate(staff, command)
    await service.delegate(staff, command)
    expect(
      service
        .view()
        .handoffs.filter((h) => h.ticketId === a.ticketId)
        .map((h) => [h.actor, h.target]),
    ).toEqual([
      ['staff', 'agent'],
      ['agent', 'human'],
    ])
    expect(messages()).toHaveLength(2)
    await expect(
      service.delegate(staff, { ...command, target: 'human', step: 'review' }),
    ).rejects.toMatchObject({ status: 409 })
    await expect(service.delegate(staff, { ...command, step: 'field_work' })).rejects.toMatchObject({
      status: 400,
    })
    await createWorkloadService(s, directory, 25, { maintenance: 1 }).refresh()
    expect(messages()).toHaveLength(2)
  } finally {
    s.close()
  }
})

it('keeps a queued guest’s future estimate when an earlier repair overruns, then updates once when their own estimate passes', async () => {
  const start = Date.parse('2026-11-28T09:00:00Z')
  let now = start
  const store = openPilotStore(':memory:', { clock: { now: () => new Date(now) } })
  try {
    const directory = { ...createDirectory(loadPilotReference().reference), listContractors: () => [], listParties: () => [] }
    const first = await queuedJob(store, 'maintenance', 'emergency')
    const queued = await queuedJob(store, 'maintenance', 'low')
    const service = createWorkloadService(store, directory, 25, { maintenance: 1 })
    const notices = (job: typeof first) => store.engine.eventsOfCase(job.caseId).flatMap(({ payload }) =>
      payload.type === 'agent.message_sent' && payload.relatesTo?.ticketId === job.ticketId ? [payload.text] : [])
    const estimate = (job: typeof first) => service.guestEstimate(store.engine.world().cases[job.caseId], job.ticketId)
    await service.refresh()
    const firstEstimate = Date.parse(estimate(first)!)
    const laterEstimate = estimate(queued)!
    expect(Date.parse(laterEstimate)).toBeGreaterThan(firstEstimate)
    expect(notices(queued)).toHaveLength(1)

    now = firstEstimate + 60_000
    await service.refresh()
    expect(service.view().jobs.find(j => j.ticketId === first.ticketId)?.blocked).toBe('overdue')
    expect(service.view().jobs.find(j => j.ticketId === queued.ticketId)?.blocked).toBe('waiting_on_prior_job')
    expect(notices(first).at(-1)).toContain('Schätzung ist überschritten')
    expect(estimate(queued)).toBe(laterEstimate)
    expect(notices(queued)).toHaveLength(1)

    now = Date.parse(laterEstimate) + 60_000
    await service.refresh()
    await service.refresh()
    expect(estimate(queued)).toBeUndefined()
    expect(notices(queued)).toHaveLength(2)
    expect(notices(queued).at(-1)).toMatch(/vorheriger Einsatz dauert länger/i)
  } finally {
    store.close()
  }
})

it('limits planning commands to staff and scopes the meeting-agent credential to reviewed minutes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workload-http-')),
    s = openPilotStore(':memory:')
  const origin = 'http://127.0.0.1:8801',
    secret = 'local-test-integration-credential'
  try {
    const { app } = createPilotApp({
      store: s,
      origin,
      passcode: 'operator-test-code',
      mediaDir: dir,
      meetingImportToken: secret,
    })
    const path = '/api/pilot/integrations/meetings'
    const body = {
      kind: 'meeting',
      meetingId: 'ops-review',
      requestId: randomUUID(),
      startedAt: s.clock.now().toISOString(),
      participants: [{ team: 'maintenance' }],
      actions: [{ taskKind: 'arrange_repair', team: 'maintenance' }],
    }
    const send = (url: string, data: unknown, headers: Record<string, string> = {}) =>
      app.request(origin + url, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(data),
      })
    expect((await app.request(origin + '/api/pilot/workload')).status).toBe(401)
    expect((await send(path, body)).status).toBe(401)
    const bearer = { authorization: 'Bearer ' + secret }
    expect((await send(path, body, bearer)).status).toBe(200)
    expect((await send(path, { ...body, requestId: randomUUID() }, bearer)).status).toBe(200)
    expect(
      (await send(path, { kind: 'complete', itemId: 'abc', requestId: randomUUID() }, bearer)).status,
    ).toBe(400)
    expect((await send('/api/pilot/workload/decisions', body, bearer)).status).toBe(401)
    const task = s.workloadJournal.entries().map(e => e.record).find(r => r.kind === 'task')
    if (!task || task.kind !== 'task') throw new Error('Expected the imported action item')
    const revision = s.workloadJournal.revision()
    expect((await send(path, {
      ...body, meetingId: 'additional-minutes', requestId: randomUUID(),
      changes: [{ kind: 'decide', expectedRevision: 0, itemId: task.task.id, decision: 'approve' }],
    }, bearer)).status).toBe(400)
    expect(s.workloadJournal.revision()).toBe(revision)
    expect(s.workloadJournal.entries().some(e => e.record.kind === 'decide')).toBe(false)
    const login = await send(
      '/api/pilot/login',
      { passcode: 'operator-test-code' },
      { 'x-requested-with': 'backoffice' },
    )
    const response = await app.request(origin + '/api/pilot/workload', {
      headers: { cookie: login.headers.get('set-cookie')!.split(';')[0] },
    })
    expect(response.status).toBe(200)
    const data = (await response.json()) as {
      operations: { meetings: unknown[]; tasks: unknown[] }
      jobs: unknown[]
    }
    expect(data.operations.meetings).toHaveLength(1)
    expect(data.operations.tasks).toHaveLength(1)
    expect(data.jobs).toMatchObject([{ kind: 'action', team: 'maintenance' }])
  } finally {
    s.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('acknowledges historical imports during a main-store outage and scopes retries to the accepted tasks', async () => {
  const dir=mkdtempSync(join(tmpdir(),'meeting-ack-')),store=openPilotStore(':memory:')
  const secret='local-scoped-meeting-credential', origin='http://127.0.0.1:8801'
  try {
    const existing=await queuedJob(store,'maintenance','normal')
    const guard=vi.fn(()=>{throw Error('main unavailable')})
    const {app,workload}=createPilotApp({origin,store,mediaDir:dir,passcode:'operator-test-code',meetingImportToken:secret,mainOwnsReservation:guard})
    const before=store.engine.world().seq
    const refresh=vi.spyOn(workload,'refresh').mockRejectedValue(Error('worker not available'))
    const body={kind:'meeting',requestId:randomUUID(),meetingId:'team-standup',startedAt:store.clock.now().toISOString(),
      participants:[{team:'local_ops'}],actions:[{taskKind:'follow_up',team:'local_ops'}]}
    const send=(input:typeof body)=>app.request(origin+'/api/pilot/integrations/meetings',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+secret},body:JSON.stringify(input)})
    const response=await send(body)
    expect(response.status).toBe(200)
    const initial=await response.json() as {meetingId:string;acceptedRevision:number;revision:number;taskIds:string[];itemRevisions:Record<string,number>}
    const [ownTask]=initial.taskIds
    expect(initial).toEqual({saved:true,meetingId:expect.stringMatching(/^meeting_/),acceptedRevision:1,revision:1,taskIds:[ownTask],itemRevisions:{[ownTask]:0}})
    expect(store.engine.world().seq).toBe(before)
    expect(store.engine.eventsOfCase(existing.caseId).some(e=>e.payload.type==='agent.message_sent')).toBe(false)
    expect(guard).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await workload.ops.apply(asId<StaffId>('manager'),{...body,requestId:randomUUID(),expectedRevision:1,actions:[...body.actions,{taskKind:'review_payment',team:'finance'}]})
    const current=workload.ops.view(), otherTask=current.meetings[0].taskIds[1]
    expect(otherTask).toBeTruthy()
    const retried=await send(body)
    expect(await retried.json()).toEqual({...initial,saved:true,revision:2})
    expect(initial.taskIds).not.toContain(otherTask)
    expect(workload.ops.view().tasks).toHaveLength(2)
  } finally {store.close();rmSync(dir,{recursive:true,force:true})}
})
