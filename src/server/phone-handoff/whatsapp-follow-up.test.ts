import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { asId, type CaseId, type TicketCreated } from '@core/contracts'
import { ticketCreated } from '@core/state/fixtures'
import { DESK_PLAYBOOK } from '@core/ticket-desk'
import { createHarness } from '../http/test-support'
import { fileMissedWhatsAppCall } from './whatsapp-follow-up'

async function setup(language = 'en') {
  const h = createHarness()
  const caseId = await h.engine.openCase({ reservationId: asId('r_now'), channel: 'whatsapp', language })
  const guestLeg = randomUUID()
  async function addTicket(overrides: Partial<TicketCreated> = {}, caseIds: CaseId[] = [caseId]) {
    const { unitId, buildingId, reservationId } = h.engine.world().cases[caseId]
    const id = h.deps.ids.next('ticket')
    const payload = ticketCreated(id, caseIds, {
      team: 'guest_comms',
      scope: { level: 'reservation', unitId, buildingId, reservationId },
      derivedFrom: { playbookId: DESK_PLAYBOOK, playbookVersion: 1, workRuleId: 'whatsapp_intake' },
      ...overrides,
    })
    await h.engine.submit([{ actor: { kind: 'system', component: 'test' }, payload }])
    return id
  }
  const file = (current = () => true) => fileMissedWhatsAppCall(h.deps, { caseId, guestLeg }, current)
  return { ...h, caseId, guestLeg, file, addTicket }
}

it('keeps one staff review on the private intake ticket after duplicate sync and withdrawal', async () => {
  const h = await setup('de')
  const ticketId = await h.addTicket()
  const before = h.engine.events.length
  expect(await Promise.all([h.file(), h.file()])).toEqual(['done', 'done'])
  const [q] = Object.values(h.engine.world().questions)
  expect(q).toMatchObject({ team: 'guest_comms', caseIds: [h.caseId], ticketId, urgency: 'now',
    status: 'open', text: expect.stringContaining('WhatsApp-Anruf verpasst') })
  expect(h.engine.events.slice(before).map((e) => e.payload.type)).toEqual(['question.asked'])
  expect(JSON.stringify(q)).not.toContain(h.guestLeg)
  await h.engine.submit([{ actor: { kind: 'system', component: 'test' },
    payload: { type: 'question.withdrawn', questionId: q.id, reason: 'no_longer_needed' } }])
  expect(await h.file()).toBe('done')
  expect(h.engine.world().questions[q.id].status).toBe('withdrawn')
  const nextCall = { caseId: h.caseId, guestLeg: randomUUID() }
  expect(await fileMissedWhatsAppCall(h.deps, nextCall, () => true)).toBe('done')
  expect(Object.keys(h.engine.world().questions)).toHaveLength(2)
})

it('keeps a review case-local when a ticket is shared or has a different reservation', async () => {
  const h = await setup()
  const second = await h.engine.openCase({ reservationId: asId('r_south'), channel: 'whatsapp' })
  await h.addTicket({}, [h.caseId, second])
  const c = h.engine.world().cases[h.caseId]
  await h.addTicket({ scope: { level: 'reservation', buildingId: c.buildingId, unitId: c.unitId, reservationId: asId('r_south') } })
  expect(await h.file()).toBe('done')
  const [q] = Object.values(h.engine.world().questions)
  expect(q.caseIds).toEqual([h.caseId])
  expect(q.ticketId).toBeUndefined()
  expect(h.engine.world().cases[second].questionIds).toEqual([])
})

it('rechecks a revoked sender binding under the engine guard', async () => {
  const h = await setup()
  const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  expect(await h.file(current)).toBe('obsolete')
  expect(h.engine.world().cases[h.caseId].questionIds).toEqual([])
})

it('rechecks checkout under the guard and never files to an expired stay', async () => {
  const h = await setup()
  const submit = h.engine.submit
  vi.spyOn(h.deps.engine, 'submit').mockImplementationOnce((events, guard) => {
    h.clock.set('2026-12-01T12:00:00Z')
    return submit(events, guard)
  })
  expect(await h.file()).toBe('obsolete')
  expect(Object.keys(h.engine.world().questions)).toHaveLength(0)
})

it('retries a changed ticket selection and a transient write without losing the task', async () => {
  const h = await setup()
  const submit = h.engine.submit
  vi.spyOn(h.deps.engine, 'submit').mockImplementationOnce(async (events, guard) => {
    await h.addTicket()
    return submit(events, guard)
  })
  expect(await h.file()).toBe('retry')
  expect(Object.keys(h.engine.world().questions)).toHaveLength(0)
  vi.spyOn(h.deps.engine, 'submit').mockRejectedValueOnce(new Error('temporary store failure'))
  await expect(h.file()).rejects.toThrow('temporary store failure')
  expect(await h.file()).toBe('done')
  const [q] = Object.values(h.engine.world().questions)
  expect(q.ticketId).toBe(h.engine.world().cases[h.caseId].ticketIds[0])
})
