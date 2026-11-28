import { describe, expect, it } from 'vitest'
import type { EventEnvelope, EventPayload } from '../../core/contracts/events'
import { asId, isoTime, type TicketId } from '../../core/contracts/ids'
import { createVoiceHandoverDemo } from './demo-engine'
import { buildLiveCopilot } from './copilot'

const fixture = (language: 'en' | 'de' = 'en') => createVoiceHandoverDemo({ language, clock: { now: () => new Date('2026-11-28T12:00:00Z') } })

describe('staff live copilot', () => {
  it('uses the newest guest or staff turn while preserving case history and failed self-help', async () => {
    const d = fixture()
    const guest = { kind: 'guest' as const, reservationId: d.reservationId }
    const staff = { kind: 'staff' as const, staffId: d.staffId }
    const view = () => buildLiveCopilot(d.engine.world().cases[d.caseId], d.engine.eventsOfCase(d.caseId), d.directory, d.redactor.generic, 'staff')
    expect(view().listening).toBe(true)
    expect(view().situation.join(' ')).toContain('Already tried without success')
    expect(view().suggestion).toContain('basin')
    expect(view().sources).toContainEqual({ label: 'Unit record · Fixture', value: 'Einhebelmischer M2' })
    await d.engine.submit([{ actor: guest, payload: { type: 'guest.message_received', caseId: d.caseId,
      messageId: d.ids.next('message'), text: 'Water is on the floor.', via: 'voice', mediaIds: [] } }])
    expect(view().suggestion).toContain('still spreading')
    await d.engine.submit([{ actor: staff, payload: { type: 'staff.message_sent', staffId: d.staffId,
      caseId: d.caseId, messageId: d.ids.next('message'), text: 'I will send the maintenance team.' } }])
    expect(view().suggestion).toContain('update you next')
    await d.engine.submit([{ actor: guest, payload: { type: 'guest.message_received', caseId: d.caseId,
      messageId: d.ids.next('message'), text: 'Can I get a refund?', via: 'voice', mediaIds: [] } }])
    expect(view().suggestion).toContain('refund request reviewed')
    expect(view().situation.join(' ')).toContain('Dripping')
  })

  it('marks empty records and unconfirmed arrival times explicitly in German', () => {
    const d = fixture('de')
    const c = d.engine.world().cases[d.caseId]
    c.transcript.push({ id: d.ids.next('message'), from: 'guest', at: c.openedAt, text: 'Wann kommt der Handwerker?', mediaIds: [] })
    const unknown = { getUnit: () => undefined, getReservation: () => undefined, nextCheckIn: () => undefined }
    const view = buildLiveCopilot(c, [], unknown, d.redactor.generic, 'waiting')
    expect(view.listening).toBe(false)
    expect(view.suggestion).toContain('noch kein bestätigter Termin')
    expect(view.sources).toContainEqual({ label: 'Wohnungsakte · Armatur', value: 'Nicht hinterlegt' })
    expect(view.sources).toContainEqual({ label: 'Buchungskalender · Nächster Check-in', value: 'Nicht hinterlegt' })
  })

  it('recommends secure verification and redacts every free-text value exposed to staff', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    c.transcript.push({ id: d.ids.next('message'), from: 'guest', at: c.openedAt, text: 'My door code is 123456, I am at guest@example.test.', mediaIds: [] })
    c.selfHelp[0].stepId += ' guest@example.test'
    const u = d.directory.getUnit(c.unitId)!
    u.attributes['bathroom.tap.model'] = 'M2 guest@example.test'
    u.attributes['wifi.password'] = 'unlisted-secret'
    const view = buildLiveCopilot(c, [], { ...d.directory, getUnit: () => u }, d.redactor.generic, 'staff')
    expect(view.suggestion).toContain('secure verification')
    expect(view.sources).toHaveLength(0)
    const output = JSON.stringify(view)
    expect(output).toContain('[EMAIL]')
    expect(output).not.toMatch(/guest@example|123456|unlisted-secret/)
    c.transcript.pop()
    const equipment = buildLiveCopilot(c, [], { ...d.directory, getUnit: () => u }, d.redactor.generic, 'staff')
    expect(equipment.sources).toContainEqual({ label: 'Unit record · Fixture', value: 'M2 [EMAIL]' })
    expect(JSON.stringify(equipment)).not.toContain('unlisted-secret')
  })

  it('quotes only an active, explicitly confirmed visit window belonging to this case', () => {
    const d = fixture()
    const c = d.engine.world().cases[d.caseId]
    const ticketId = asId<TicketId>('ticket-a')
    c.ticketIds = [ticketId]
    const window = { from: isoTime(new Date('2026-11-29T10:00:00Z')), to: isoTime(new Date('2026-11-29T12:00:00Z')) }
    const ledger: EventEnvelope[] = []
    const append = (payload: EventPayload) => ledger.push({ payload, at: c.openedAt, seq: ledger.length + 1,
      id: d.ids.next('event'), actor: { kind: 'system', component: 'test' } })
    const view = () => buildLiveCopilot(c, ledger, d.directory, d.redactor.generic, 'staff')
    append({ type: 'guest.message_received', caseId: c.id, messageId: d.ids.next('message'), text: 'When will the plumber arrive?', via: 'voice', mediaIds: [] })
    append({ type: 'ticket.scheduled', ticketId: asId<TicketId>('other-ticket'), window, source: 'contractor' })
    append({ type: 'ticket.scheduled', ticketId, window, source: 'agent' })
    expect(view().suggestion).toContain('don’t have a confirmed appointment')
    append({ type: 'ticket.scheduled', ticketId, window, source: 'contractor' })
    expect(view().suggestion).toContain('10:00 UTC')
    append({ type: 'ticket.closed', ticketId, reason: 'cancelled' })
    expect(view().suggestion).toContain('don’t have a confirmed appointment')
  })
})
