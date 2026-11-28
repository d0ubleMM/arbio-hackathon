import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventEnvelope, MessageId, QuestionId, TicketId } from '@core/contracts'
import { createEngineIoWith } from './index'
import { createHarness, Log, opened, S01, ticketCreated } from './test-support'

const CASE = asId<CaseId>('case_mirror')
const TICKET = asId<TicketId>('ticket_mirror')

function setup() {
  const harness = createHarness()
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
}

describe('mirror', () => {
  it('keeps the company ticket system in step and writes analytics rows', async () => {
    const { harness, log, io } = setup()
    const created = log.add(ticketCreated(TICKET, CASE))
    const first = await io.mirror([created], log.world)
    expect(first.map(event => event.payload)).toEqual([{ type: 'ticket.external_synced', ticketId: TICKET, system: 'simulated', externalId: 'SIM-00001', operation: 'create' }])
    log.addAll(first)
    const [external] = harness.tickets.list()
    expect(external).toMatchObject({ title: 'Gastherme zeigt F.28', team: 'maintenance', priority: 'emergency', buildingId: S01.buildingId, unitId: S01.unitId })
    expect(external?.description).toContain('Boiler shows F.28')
    expect(external?.description).not.toContain(S01.guestPhone)

    const batch: EventEnvelope[] = [
      log.add({ type: 'ticket.updated', ticketId: TICKET, changes: { priority: 'high' }, reason: 'guest found the heater enough' }),
      log.add({ type: 'ticket.work_reported', ticketId: TICKET, contractorId: S01.kowalczyk, outcome: 'needs_part', details: { cause: 'Ignition electrode broken', partNeeded: 'ignition electrode' }, sourceMessageId: asId<MessageId>('msg_1'), confidence: 0.8 }),
      log.add({ type: 'ticket.closed', ticketId: TICKET, reason: 'guest_confirmed' }),
    ]
    const rest = await io.mirror(batch, log.world)
    expect(rest.map(event => event.payload.type === 'ticket.external_synced' && event.payload.operation)).toEqual(['update', 'comment', 'close'])
    const after = harness.tickets.list()[0]
    expect(after?.comments[0]).toContain('Part needed: ignition electrode')
    expect(after?.closed).toBe('guest_confirmed')
    await harness.analytics.flush()
    expect(harness.analytics.rows().map(row => row.type)).toEqual(['ticket.created', 'ticket.updated', 'ticket.work_reported', 'ticket.closed'])
  })

  it('does not create a ticket twice and survives a failing ticket system', async () => {
    const { harness, log, io } = setup()
    const created = log.add(ticketCreated(TICKET, CASE))
    log.addAll(await io.mirror([created], log.world))
    expect(await io.mirror([created], log.world)).toEqual([])
    harness.deps.sinks.tickets = { ...harness.tickets, update: async () => Promise.reject(new Error('503')) }
    const updated = log.add({ type: 'ticket.updated', ticketId: TICKET, changes: { title: 'x' }, reason: 'r' })
    expect(await io.mirror([updated], log.world)).toEqual([])
  })

  it('never waits for or fails on the analytics store', async () => {
    const { harness, log, io } = setup()
    harness.deps.sinks.analytics = { write: () => new Promise(() => undefined), flush: async () => undefined, close: async () => undefined }
    const event = log.add({ type: 'question.withdrawn', questionId: asId<QuestionId>('q_1'), reason: 'no_longer_needed' })
    expect(await io.mirror([event], log.world)).toEqual([])
    harness.deps.sinks.analytics = { write: () => Promise.reject(new Error('down')), flush: async () => undefined, close: async () => undefined }
    expect(await io.mirror([event], log.world)).toEqual([])
  })
})
