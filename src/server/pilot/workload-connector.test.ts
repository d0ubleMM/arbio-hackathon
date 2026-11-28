import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { asId, type BuildingId, type ReservationId, type StaffId, type UnitId } from '../../core/contracts/ids'
import type { Directory, Party } from '../../core/contracts/reference'
import { createDirectory } from '../directory'
import { createRedactor, createSecretResolver } from '../security'
import { createPilotCases } from './cases'
import { createPilotIntelligence } from './intelligence'
import { loadPilotReference } from './reference'
import { openPilotStore } from './store'
import { createHttpPilotTicketConnector, createPilotTicketBridge } from './ticket-bridge'
import { createWorkloadService } from './workload-service'

it('sends planning and owner changes through the HTTPS connector, announces cumulative threshold crossings and resumes from acknowledged writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-planning-connector-'))
  const db = join(dir, 'pilot.sqlite')
  const epoch = Date.parse('2026-11-28T12:00:00Z')
  const time = (minutes: number) => new Date(epoch + minutes * 60_000).toISOString()
  const clock = { now: () => new Date(epoch) }
  let store = openPilotStore(db, { clock })
  try {
    const { reference } = loadPilotReference()
    const member: Party = { id: 'crew-42', name: 'Private Colleague', team: 'local_ops', role: 'staff', languages: [] }
    const directory: Directory = { ...createDirectory(reference), listContractors: () => [], listParties: () => [member] }
    const redactor = createRedactor({ directory, secrets: createSecretResolver(reference.secrets) })
    const cases = createPilotCases(store, directory, redactor, createPilotIntelligence({ directory, redactor, logger: { info() {}, warn() {}, error() {} } }))
    const reservationId = asId<ReservationId>('private-reservation')
    const caseId = await store.openCase({ buildingId: asId<BuildingId>('private-building'), unitId: asId<UnitId>('private-unit'), reservationId, language: 'en' })
    await cases.engine.submit([{ actor: { kind: 'guest', reservationId }, payload: {
      type: 'guest.message_received', caseId, messageId: store.ids.next('message'), mediaIds: [], via: 'chat',
      text: 'No hot water throughout the apartment. I already checked all the fixtures. Private Guest, guest@example.test, 773311.',
    } }])
    const plan = store.engine.world().cases[caseId].plan!
    await cases.confirmPlan(caseId, reservationId, plan.planId, plan.version)
    const [ticketId] = store.engine.world().cases[caseId].ticketIds
    const externalId = 'EXT-4251'
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(String(init?.body))
      return request.operation === 'create' ? Response.json({ externalId }) : new Response(null, { status: 204 })
    })
    const endpoint = 'https://partner.example/jobs'
    const token = 'private-test-token'
    const services = () => ({
      workload: createWorkloadService(store, directory, 30, { maintenance: 1, local_ops: 1 }),
      bridge: createPilotTicketBridge({ store, directory, mode: 'external', connector: createHttpPilotTicketConnector({ endpoint, token, fetch: send }) }),
    })
    let current = services()
    const refresh = async () => {
      await current.workload.refresh()
      await current.bridge.sync()
    }
    const notices = () => store.engine.eventsOfCase(caseId).flatMap(({ actor, payload }) =>
      actor.kind === 'agent' && actor.component === 'proactive' && payload.type === 'agent.message_sent' ? [payload] : [])
    const requests = () => send.mock.calls.map(([url, init]) => {
      expect(String(url)).toBe(endpoint)
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token)
      expect(String(init?.body)).not.toMatch(/Private Guest|Private Colleague|private-|773311|guest@example|all the fixtures/i)
      return { key: new Headers(init?.headers).get('idempotency-key'), payload: JSON.parse(String(init?.body)) }
    })
    function expectPlanning(eta: string, team: 'local_ops' | 'maintenance') {
      const latest = requests().at(-1)!
      expect(latest.key).toMatch(/^[0-9a-f]{64}$/)
      expect(latest.payload).toEqual({ operation: 'update', externalId, patch: { planning: {
        revision: expect.any(Number), estimatedCompletionAt: eta, confidence: 'low', waitingFor: null, responsibleTeam: team,
      } } })
    }
    await current.bridge.sync()
    expect(requests().map(r => r.payload.operation)).toEqual(['create'])
    await refresh()
    expectPlanning(time(60), 'maintenance')
    expect(notices()).toHaveLength(1)

    const staffId = asId<StaffId>('private-operator')
    await current.workload.ops.apply(staffId, { kind: 'assign', expectedRevision: 0, itemId: ticketId, requestId: 'owner-change', team: 'local_ops', memberId: member.id })
    await refresh()
    expectPlanning(time(30), 'local_ops')
    expect(notices()).toHaveLength(2)
    expect(store.engine.eventsOfCase(caseId).filter(e=>e.payload.type==='facts.asserted' && e.payload.assertions.some(a=>a.key.startsWith('pilot.workload.estimate.'))).map(e=>JSON.stringify(e.payload)).join(' ')).not.toContain(member.id)
    expect(notices().at(-1)?.text).toMatch(/30 minutes earlier/)

    const reserve = (from: number, to: number) => current.workload.ops.apply(staffId, { kind: 'meeting', reserveCapacity:true, requestId: 'import-' + from, meetingId: 'meeting-' + from,
      startedAt: time(from), endedAt: time(to), participants: [{ team: 'local_ops', memberId: member.id }], minutes: ['capacity_reviewed'],
    })
    await reserve(0, 10)
    await refresh()
    expectPlanning(time(40), 'local_ops')
    expect(notices()).toHaveLength(2)
    await reserve(10, 30)
    await refresh()
    expectPlanning(time(60), 'local_ops')
    expect(notices()).toHaveLength(3)
    expect(notices().at(-1)?.text).toMatch(/30 minutes later/)
    for (const n of notices()) {
      expect(n).toMatchObject({ caseId, kind: 'status', relatesTo: { ticketId } })
      expect(n.text).not.toMatch(/private|773311|crew-42|EXT-4251|guest@example|all the fixtures/i)
    }
    const before = requests()
    expect(before).toHaveLength(5)
    expect(new Set(before.map(r => r.key)).size).toBe(5)
    store.close()
    store = openPilotStore(db, { clock })
    current = services()
    await refresh()
    await refresh()
    expect(requests()).toEqual(before)
    expect(notices()).toHaveLength(3)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
