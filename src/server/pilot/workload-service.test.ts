import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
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
    async function job(team: Team, priority: TicketPriority) {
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
    const a = await job('maintenance', 'low')
    const messages = () =>
      s.engine.eventsOfCase(a.caseId).filter((e) => e.payload.type === 'agent.message_sent')
    await service.refresh()
    expect(messages()).toHaveLength(1)
    const first = service.guestEstimate(s.engine.world().cases[a.caseId], a.ticketId)
    expect(first).toBeTruthy()
    await service.refresh()
    expect(messages()).toHaveLength(1)
    await job('maintenance', 'emergency')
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
