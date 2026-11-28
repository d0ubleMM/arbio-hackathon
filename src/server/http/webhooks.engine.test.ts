import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EffectId, EventPayload, IsoTime, TicketId } from '@core/contracts'
import { createMockMessaging } from '@adapters/mock'
import { createEngine } from '@server/engine/create-engine'
import { createHarness as ioHarness, opened, S01, ticketCreated } from '@server/engine/io/test-support'
import { createApp } from './app'
import { createHarness as httpHarness } from './test-support'

/**
 * The defect as an outsider used it (security audit: access-1, inbound-1, inbound-2, storage-1): the real engine
 * behind the real HTTP app, the mock channel as selectAdapters wires it in a demo without a provider, and one
 * unsigned message "from" a craftsman's number sent through the tunnel.
 */

const LOCAL_ENV = { incoming: { socket: { remoteAddress: '127.0.0.1' } } }
const TUNNEL = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', 'cf-ray': '8f0c1d2e3a4b5c6d-TXL', 'x-forwarded-for': '203.0.113.9' }
const SYSTEM = { kind: 'system', component: 'test' } as const
const CASE = asId<CaseId>('case_webhook')
const TICKET = asId<TicketId>('ticket_webhook')
const AT = asId<IsoTime>('2026-11-28T10:40:00.000Z')

const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

describe('a forged craftsman message through the tunnel, real engine', () => {
  it('leaves the accepted ticket as it is and records nothing from the craftsman', async () => {
    const io = ioHarness({ now: AT })
    const engine = createEngine(io.deps)
    await engine.start()
    const setup: EventPayload[] = [
      opened(CASE, S01.reservationId, S01.unitId, S01.buildingId),
      ticketCreated(TICKET, CASE, { category: 'tap', title: 'Wasserhahn im Bad tropft', skill: 'plumbing', priority: 'normal' }),
      { type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_webhook') },
      { type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: 'wamid-job-1' },
      { type: 'ticket.accepted', ticketId: TICKET, contractorId: S01.kowalczyk },
    ]
    await engine.submit(setup.map((payload) => ({ actor: SYSTEM, payload })))
    expect(engine.world().tickets[TICKET]?.status).toBe('accepted')

    const http = httpHarness()
    const app = createApp({ ...http.deps, engine, contractorChannel: createMockMessaging() }, { pingMs: 50, webDistDir: '/nonexistent-web-dist' })
    const forged = [{ providerMessageId: 'forged-1', fromE164: S01.kowalczykPhone, at: AT, text: 'Kartusche getauscht, erledigt.' }]
    const response = await app.fetch(new Request('http://localhost/webhooks/vonage/inbound', { method: 'POST', headers: TUNNEL, body: JSON.stringify(forged) }), LOCAL_ENV)
    await settle()

    expect(response.status).toBe(404)
    expect(engine.world().tickets[TICKET]?.status).toBe('accepted')
    const types = (await io.deps.store.readFrom(0)).map((event) => event.payload.type)
    expect(types).not.toContain('contractor.message_received')
    expect(types).not.toContain('ticket.work_reported')
    await engine.stop()
  })
})
